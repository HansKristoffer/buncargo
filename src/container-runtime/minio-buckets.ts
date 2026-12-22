import { getErrorMessage, timeoutSignal, typedSwitch } from "hanzio";
import {
	abortableSleep,
	exponentialBackoff,
	remainingTime,
} from "../core/deadline";
import { sha256Hex } from "../core/sha256";
import type {
	MinioBucketPolicy,
	ResolvedMinioBucket,
	ResolvedService,
} from "../types";

const DEFAULT_REGION = "us-east-1";
const SERVICE_NAME = "s3";
const REQUEST_TIMEOUT_MS = 10_000;
/** What the try made at the deadline still gets, to say what is wrong. */
const LAST_TRY_MS = 1000;
const RETRY_BACKOFF = exponentialBackoff({ initialMs: 50, maxMs: 500 });

interface S3Request {
	method: "PUT" | "DELETE";
	/** A bucket, with `?policy` or no query. */
	url: URL;
	body?: string;
	accessKey: string;
	secretKey: string;
}

function hmac(key: Buffer | string, data: string): Buffer {
	return new Bun.CryptoHasher("sha256", key).update(data).digest();
}

/**
 * AWS Signature Version 4 headers for a single S3 request to MinIO. Pure and
 * dependency-free.
 */
export function signS3Request(
	input: S3Request & { now: Date },
): Record<string, string> {
	const payloadHash = sha256Hex(input.body ?? "");
	// `20261122T120000Z`
	const timestamp = input.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
	const dateStamp = timestamp.slice(0, 8);

	// In the order SigV4 signs them: by name.
	const signed = {
		host: input.url.host,
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": timestamp,
	};
	const signedHeaders = Object.keys(signed).join(";");
	const canonicalRequest = [
		input.method,
		input.url.pathname,
		// `?policy` as SigV4 spells it, `policy=`.
		input.url.searchParams.toString(),
		...Object.entries(signed).map(([name, value]) => `${name}:${value}`),
		"",
		signedHeaders,
		payloadHash,
	].join("\n");

	const scope = `${dateStamp}/${DEFAULT_REGION}/${SERVICE_NAME}/aws4_request`;
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		timestamp,
		scope,
		sha256Hex(canonicalRequest),
	].join("\n");

	const kDate = hmac(`AWS4${input.secretKey}`, dateStamp);
	const kRegion = hmac(kDate, DEFAULT_REGION);
	const kService = hmac(kRegion, SERVICE_NAME);
	const kSigning = hmac(kService, "aws4_request");
	const signature = hmac(kSigning, stringToSign).toString("hex");

	return {
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": timestamp,
		authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
	};
}

/** S3 bucket policy JSON matching MinIO's `mc anonymous set <policy>`. */
export function minioBucketPolicyJson(
	bucket: string,
	policy: Exclude<MinioBucketPolicy, "none">,
): string {
	const bucketArn = `arn:aws:s3:::${bucket}`;
	const objectArn = `${bucketArn}/*`;
	const allow = (actions: string[], resource: string) => ({
		Effect: "Allow",
		Principal: { AWS: ["*"] },
		Action: actions,
		Resource: [resource],
	});
	const statements = typedSwitch(policy, {
		download: () => [allow(["s3:GetObject"], objectArn)],
		upload: () => [allow(["s3:PutObject"], objectArn)],
		public: () => [
			allow(["s3:GetBucketLocation", "s3:ListBucket"], bucketArn),
			allow(["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], objectArn),
		],
	});

	return JSON.stringify({ Version: "2012-10-17", Statement: statements });
}

/**
 * Send one signed S3 request, retrying transient boot errors (connection resets
 * right after TCP port bind or HTTP 503 while MinIO finishes initializing) up
 * to `readyTimeoutMs`.
 */
async function s3Call(
	input: S3Request & { readyTimeoutMs: number; signal?: AbortSignal },
): Promise<Response> {
	const { url, method, body, signal } = input;
	const deadline = performance.now() + input.readyTimeoutMs;

	for (let attempt = 0; ; attempt++) {
		signal?.throwIfAborted();
		const headers = signS3Request({ ...input, now: new Date() });
		if (body !== undefined) headers["content-type"] = "application/json";

		const timeoutMs = Math.max(LAST_TRY_MS, remainingTime(deadline));
		try {
			const response = await fetch(url, {
				method,
				headers,
				body,
				signal: timeoutSignal(Math.min(REQUEST_TIMEOUT_MS, timeoutMs), signal),
			});
			if (response.status !== 503 || remainingTime(deadline) === 0) {
				return response;
			}
			// Drain body before retrying so the keep-alive socket can be reused.
			await response.text().catch(() => {});
		} catch (error) {
			signal?.throwIfAborted();
			if (remainingTime(deadline) === 0) {
				const reason = getErrorMessage(error);
				const message = `Could not reach MinIO at ${url.origin} to configure buckets: ${reason}. Verify the minio container is running and reachable.`;
				throw new Error(message);
			}
		}

		const waitMs = Math.min(RETRY_BACKOFF(attempt), remainingTime(deadline));
		await abortableSleep(waitMs, signal);
	}
}

/**
 * Create every configured bucket on a running MinIO instance and apply its
 * anonymous access policy when requested. Idempotent across warm restarts.
 */
export async function ensureMinioBuckets(input: {
	endpoint: string;
	accessKey: string;
	secretKey: string;
	buckets: readonly ResolvedMinioBucket[];
	readyTimeoutMs: number;
	signal?: AbortSignal;
}): Promise<void> {
	const { endpoint, buckets, ...access } = input;

	/** One change to a bucket; `alreadyMade` is the status that says it stands. */
	async function change(
		bucket: string,
		action: string,
		request: {
			method: "PUT" | "DELETE";
			query?: string;
			body?: string;
			alreadyMade?: number;
		},
	): Promise<void> {
		const { method, query = "", body, alreadyMade } = request;
		const url = new URL(`${endpoint}/${encodeURIComponent(bucket)}${query}`);
		const response = await s3Call({ ...access, method, url, body });
		if (response.ok || response.status === alreadyMade) return;

		const detail = (await response.text().catch(() => "")).trim();
		const suffix = detail ? ` (${detail.slice(0, 200)})` : "";
		const message = `Failed to ${action} on MinIO bucket "${bucket}" at ${endpoint}: HTTP ${response.status}${suffix}. Check user/password on service.minio() and S3 bucket naming rules.`;
		throw new Error(message);
	}

	await Promise.all(
		buckets.map(async ({ name, policy }) => {
			// 409: BucketAlreadyOwnedByYou / BucketAlreadyExists.
			await change(name, "create bucket", { method: "PUT", alreadyMade: 409 });

			if (policy === "none") {
				await change(name, "clear anonymous policy", {
					method: "DELETE",
					query: "?policy",
					alreadyMade: 404,
				});
			} else if (policy) {
				await change(name, `set "${policy}" policy`, {
					method: "PUT",
					query: "?policy",
					body: minioBucketPolicyJson(name, policy),
				});
			}
		}),
	);
}

/** Run a ready service's built-in initializer, where its preset has one. */
export async function initializeReadyService(
	config: ResolvedService,
	port: number | undefined,
	signal?: AbortSignal,
): Promise<void> {
	if (config.preset !== "minio" || !config.buckets?.length) return;
	if (port === undefined) return;

	await ensureMinioBuckets({
		endpoint: `http://127.0.0.1:${port}`,
		accessKey: String(config.staticEnv?.MINIO_ROOT_USER ?? "minioadmin"),
		secretKey: String(config.staticEnv?.MINIO_ROOT_PASSWORD ?? "minioadmin"),
		buckets: config.buckets,
		readyTimeoutMs: config.healthTimeout,
		signal,
	});
}
