export interface AppEnv extends Env {
	/** Cloudflare Dashboard -> Bindings -> VPC Network binding (recommended name: PRINTER_VPC) */
	PRINTER_VPC?: Fetcher;
	/** Optional fallback VPC Network binding names */
	PRIVATE_NETWORK?: Fetcher;
	VPC?: Fetcher;
	/** Printer private IP or internal hostname configured in Cloudflare Dashboard */
	PRINTER_HOST?: string;
	/** Printer raw TCP port configured in Cloudflare Dashboard (defaults to 9100) */
	PRINTER_PORT?: string;
	/** Optional API token (Secret) configured in Cloudflare Dashboard */
	PRINT_TOKEN?: string;
	/** Set to "true" in Cloudflare Dashboard to allow overriding host/port per request */
	ALLOW_CUSTOM_TARGET?: string;
}

interface PrintTarget {
	hostname: string;
	port: number;
}

interface ParsedPrintRequest {
	bytes: Uint8Array;
	host?: unknown;
	port?: unknown;
	readResponse: boolean;
	timeoutMs: number;
}

const DEFAULT_PORT = 9100;
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "Content-Type, Authorization, X-Print-Token",
};

function jsonResponse(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data, null, 2), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			...CORS_HEADERS,
		},
	});
}

class HttpError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "HttpError";
		this.status = status;
	}
}

function resolveVpcBinding(env: AppEnv): { name: string; binding: Fetcher } | null {
	const candidates: Array<[string, Fetcher | undefined]> = [
		["PRINTER_VPC", env.PRINTER_VPC],
		["PRIVATE_NETWORK", env.PRIVATE_NETWORK],
		["VPC", env.VPC],
	];

	for (const [name, candidate] of candidates) {
		if (candidate && typeof candidate.connect === "function") {
			return { name, binding: candidate };
		}
	}
	return null;
}

function extractRequestToken(request: Request): string | null {
	const authHeader = request.headers.get("Authorization");
	if (authHeader) {
		const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
		if (match) {
			return match[1];
		}
	}

	const customToken = request.headers.get("X-Print-Token");
	if (customToken !== null && customToken !== "") {
		return customToken;
	}
	return null;
}

async function verifyAuth(request: Request, env: AppEnv): Promise<boolean> {
	const expected = env.PRINT_TOKEN;
	if (!expected) {
		return true;
	}

	const provided = extractRequestToken(request);
	if (!provided) {
		return false;
	}

	// Hash both tokens before timingSafeEqual so differing lengths do not throw or leak length.
	const encoder = new TextEncoder();
	const [expectedDigest, providedDigest] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(expected)),
		crypto.subtle.digest("SHA-256", encoder.encode(provided)),
	]);

	const subtle = crypto.subtle as SubtleCrypto & {
		timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
	};
	if (typeof subtle.timingSafeEqual === "function") {
		return subtle.timingSafeEqual(expectedDigest, providedDigest);
	}

	const a = new Uint8Array(expectedDigest);
	const b = new Uint8Array(providedDigest);
	let diff = a.length ^ b.length;
	for (let i = 0; i < a.length && i < b.length; i++) {
		diff |= a[i] ^ b[i];
	}
	return diff === 0;
}

function parsePort(raw: unknown, fallback = DEFAULT_PORT): number {
	if (raw === undefined || raw === null || raw === "") {
		return fallback;
	}
	const port = typeof raw === "number" ? raw : Number(String(raw).trim());
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new HttpError(400, `无效的端口号: ${String(raw)}（有效范围为 1-65535）`);
	}
	return port;
}

function resolveTarget(env: AppEnv, requestedHost?: unknown, requestedPort?: unknown): PrintTarget {
	const allowCustom = env.ALLOW_CUSTOM_TARGET?.toLowerCase() === "true";
	const defaultHost = env.PRINTER_HOST?.trim() ?? "";
	const defaultPort = parsePort(env.PRINTER_PORT, DEFAULT_PORT);

	const hasRequestedHost = typeof requestedHost === "string" && requestedHost.trim().length > 0;
	const hasRequestedPort =
		requestedPort !== undefined && requestedPort !== null && String(requestedPort).trim().length > 0;

	if (!allowCustom && (hasRequestedHost || hasRequestedPort)) {
		const hostMatches = !hasRequestedHost || requestedHost.trim() === defaultHost;
		const portMatches = !hasRequestedPort || parsePort(requestedPort, defaultPort) === defaultPort;
		if (!hostMatches || !portMatches) {
			throw new HttpError(
				403,
				"当前未开启自定义目标打印机；如需按请求指定 IP/端口，请在 Cloudflare 控制台添加环境变量 ALLOW_CUSTOM_TARGET=true",
			);
		}
	}

	const hostname = hasRequestedHost && allowCustom ? requestedHost.trim() : defaultHost;
	const port = hasRequestedPort && allowCustom ? parsePort(requestedPort, defaultPort) : defaultPort;

	if (!hostname) {
		throw new HttpError(
			500,
			"未配置打印机地址 PRINTER_HOST。请在 Cloudflare 控制台 -> Worker -> Settings -> Variables and Secrets 中配置 PRINTER_HOST",
		);
	}

	if (/\s/.test(hostname) || hostname.includes("://")) {
		throw new HttpError(400, `无效的打印机主机名或 IP: ${hostname}`);
	}

	return { hostname, port };
}

function decodeBase64(input: string): Uint8Array {
	const cleaned = input.replace(/\s+/g, "");
	try {
		const binary = atob(cleaned);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	} catch {
		throw new HttpError(400, "base64 数据格式无效");
	}
}

function decodeHex(input: string): Uint8Array {
	const cleaned = input.replace(/^0x/i, "").replace(/[\s:-]+/g, "");
	if (cleaned.length === 0 || cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleaned)) {
		throw new HttpError(400, "hex 数据格式无效（需要偶数个十六进制字符）");
	}
	const bytes = new Uint8Array(cleaned.length / 2);
	for (let i = 0; i < cleaned.length; i += 2) {
		bytes[i / 2] = Number.parseInt(cleaned.slice(i, i + 2), 16);
	}
	return bytes;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

function clampTimeout(raw: unknown): number {
	if (raw === undefined || raw === null || raw === "") {
		return DEFAULT_TIMEOUT_MS;
	}
	const n = Number(raw);
	if (!Number.isFinite(n)) {
		return DEFAULT_TIMEOUT_MS;
	}
	return Math.min(Math.max(Math.round(n), 1000), 25000);
}

async function parsePrintRequest(request: Request): Promise<ParsedPrintRequest> {
	const url = new URL(request.url);
	const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();

	let bytes: Uint8Array;
	let host: unknown = url.searchParams.get("host") ?? undefined;
	let port: unknown = url.searchParams.get("port") ?? undefined;
	let appendNewline = url.searchParams.get("appendNewline") === "true";
	let appendFormFeed = url.searchParams.get("appendFormFeed") === "true";
	let readResponse = url.searchParams.get("readResponse") === "true";
	let timeoutMs = clampTimeout(url.searchParams.get("timeoutMs"));

	if (contentType.includes("application/json")) {
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			throw new HttpError(400, "JSON 请求体解析失败");
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			throw new HttpError(400, "JSON 请求体必须是对象");
		}

		host = body.host ?? host;
		port = body.port ?? port;
		appendNewline = Boolean(body.appendNewline ?? appendNewline);
		appendFormFeed = Boolean(body.appendFormFeed ?? appendFormFeed);
		readResponse = Boolean(body.readResponse ?? readResponse);
		timeoutMs = clampTimeout(body.timeoutMs ?? timeoutMs);

		if (typeof body.base64 === "string" && body.base64.length > 0) {
			bytes = decodeBase64(body.base64);
		} else if (typeof body.hex === "string" && body.hex.length > 0) {
			bytes = decodeHex(body.hex);
		} else if (typeof body.text === "string") {
			bytes = new TextEncoder().encode(body.text);
		} else {
			throw new HttpError(400, "JSON 中必须提供 text、base64 或 hex 字段");
		}
	} else if (contentType.includes("multipart/form-data")) {
		const form = await request.formData();
		host = form.get("host") ?? host;
		port = form.get("port") ?? port;
		appendNewline = form.get("appendNewline") === "true" || appendNewline;
		appendFormFeed = form.get("appendFormFeed") === "true" || appendFormFeed;
		readResponse = form.get("readResponse") === "true" || readResponse;
		timeoutMs = clampTimeout(form.get("timeoutMs") ?? timeoutMs);

		const file = form.get("file");
		const text = form.get("text");
		if (file instanceof File) {
			bytes = new Uint8Array(await file.arrayBuffer());
		} else if (typeof text === "string") {
			bytes = new TextEncoder().encode(text);
		} else {
			throw new HttpError(400, "multipart/form-data 中必须提供 file 或 text 字段");
		}
	} else {
		bytes = new Uint8Array(await request.arrayBuffer());
	}

	const extras: Uint8Array[] = [bytes];
	if (appendNewline) {
		extras.push(new Uint8Array([0x0d, 0x0a])); // \r\n
	}
	if (appendFormFeed) {
		extras.push(new Uint8Array([0x0c])); // \f
	}
	const finalBytes = extras.length > 1 ? concatBytes(extras) : bytes;

	if (finalBytes.byteLength === 0) {
		throw new HttpError(400, "打印内容不能为空");
	}
	if (finalBytes.byteLength > MAX_PAYLOAD_BYTES) {
		throw new HttpError(413, `打印数据过大（最大支持 ${MAX_PAYLOAD_BYTES / 1024 / 1024} MiB）`);
	}

	return {
		bytes: finalBytes,
		host,
		port,
		readResponse,
		timeoutMs,
	};
}

async function withTimeout<T>(promise: Promise<T>, ms: number, errorMessage: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new HttpError(504, errorMessage)), ms);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

async function readOptionalResponse(socket: Socket, maxWaitMs: number): Promise<Uint8Array> {
	const reader = socket.readable.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	const deadline = Date.now() + maxWaitMs;

	try {
		while (total < 4096) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				break;
			}
			const result = await Promise.race([
				reader.read(),
				new Promise<{ done: true; value: undefined }>((resolve) =>
					setTimeout(() => resolve({ done: true, value: undefined }), remaining),
				),
			]);
			if (result.done || !result.value) {
				break;
			}
			chunks.push(result.value);
			total += result.value.byteLength;
		}
	} catch {
		// Ignore peer read errors after print data was flushed.
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}

	return chunks.length > 0 ? concatBytes(chunks) : new Uint8Array(0);
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

async function testPrinterConnection(
	vpc: Fetcher,
	target: PrintTarget,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ remoteAddress?: string; localAddress?: string; durationMs: number }> {
	const startedAt = Date.now();
	const socket = await Promise.resolve(vpc.connect({ hostname: target.hostname, port: target.port }));

	try {
		const info = await withTimeout(
			socket.opened,
			timeoutMs,
			`连接打印机 ${target.hostname}:${target.port} 超时（${timeoutMs}ms）`,
		);
		return {
			remoteAddress: info.remoteAddress,
			localAddress: info.localAddress,
			durationMs: Date.now() - startedAt,
		};
	} finally {
		await socket.close().catch(() => {});
	}
}

async function sendPrintJob(
	vpc: Fetcher,
	target: PrintTarget,
	payload: Uint8Array,
	options: { timeoutMs: number; readResponse: boolean },
): Promise<{
	bytesSent: number;
	durationMs: number;
	remoteAddress?: string;
	responseBytes?: number;
	responseBase64?: string;
	responseText?: string;
}> {
	const startedAt = Date.now();
	const socket = await Promise.resolve(vpc.connect({ hostname: target.hostname, port: target.port }));
	let writer: WritableStreamDefaultWriter<unknown> | undefined;

	try {
		const info = await withTimeout(
			socket.opened,
			options.timeoutMs,
			`连接打印机 ${target.hostname}:${target.port} 超时（${options.timeoutMs}ms）`,
		);

		writer = socket.writable.getWriter();
		await withTimeout(writer.write(payload), options.timeoutMs, "向打印机写入数据超时");
		// Closing the writable side sends TCP FIN so port 9100 printers flush and start printing immediately.
		await withTimeout(writer.close(), options.timeoutMs, "完成打印数据写入超时");
		writer.releaseLock();
		writer = undefined;

		let responseData: Uint8Array | undefined;
		if (options.readResponse) {
			responseData = await readOptionalResponse(socket, 1200);
		} else {
			// Give the TCP stack a brief window to observe peer FIN before closing the socket cleanly.
			await Promise.race([
				socket.closed.catch(() => {}),
				new Promise<void>((resolve) => setTimeout(resolve, 300)),
			]);
		}

		return {
			bytesSent: payload.byteLength,
			durationMs: Date.now() - startedAt,
			remoteAddress: info.remoteAddress,
			...(responseData && responseData.byteLength > 0
				? {
						responseBytes: responseData.byteLength,
						responseBase64: toBase64(responseData),
						responseText: new TextDecoder().decode(responseData),
					}
				: {}),
		};
	} finally {
		if (writer) {
			writer.releaseLock();
		}
		await socket.close().catch(() => {});
	}
}

function requireVpc(env: AppEnv): { name: string; binding: Fetcher } {
	const resolved = resolveVpcBinding(env);
	if (!resolved) {
		throw new HttpError(
			500,
			"未检测到 VPC Network 绑定。请在 Cloudflare 控制台 -> Worker -> Settings -> Bindings 中添加 VPC Network，变量名设为 PRINTER_VPC",
		);
	}
	return resolved;
}

export default {
	async fetch(request: Request, env: AppEnv): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
			return new Response(null, { status: 204, headers: CORS_HEADERS });
		}

		if (url.pathname === "/api/health" || url.pathname === "/api/status") {
			if (request.method !== "GET") {
				return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
			}

			const authRequired = Boolean(env.PRINT_TOKEN);
			const authenticated = await verifyAuth(request, env);
			if (authRequired && !authenticated) {
				return jsonResponse({
					ok: true,
					authRequired: true,
					authenticated: false,
				});
			}

			const vpc = resolveVpcBinding(env);
			return jsonResponse({
				ok: true,
				authRequired,
				authenticated: true,
				vpcBound: Boolean(vpc),
				vpcBindingName: vpc?.name ?? null,
				printerConfigured: Boolean(env.PRINTER_HOST?.trim()),
				printerHost: env.PRINTER_HOST?.trim() ?? null,
				printerPort: parsePort(env.PRINTER_PORT, DEFAULT_PORT),
				allowCustomTarget: env.ALLOW_CUSTOM_TARGET?.toLowerCase() === "true",
			});
		}

		if (url.pathname === "/api/test-connection") {
			if (request.method !== "POST") {
				return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
			}

			if (!(await verifyAuth(request, env))) {
				return jsonResponse({ ok: false, error: "鉴权失败：请提供有效的 PRINT_TOKEN" }, 401);
			}

			try {
				const vpc = requireVpc(env);
				let body: Record<string, unknown> = {};
				if ((request.headers.get("Content-Type") ?? "").toLowerCase().includes("application/json")) {
					body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
				}
				const target = resolveTarget(env, body.host, body.port);
				const timeoutMs = clampTimeout(body.timeoutMs);
				const result = await testPrinterConnection(vpc.binding, target, timeoutMs);

				return jsonResponse({
					ok: true,
					message: `TCP 连接成功: ${target.hostname}:${target.port}`,
					target,
					vpcBinding: vpc.name,
					...result,
				});
			} catch (err) {
				if (err instanceof HttpError) {
					return jsonResponse({ ok: false, error: err.message }, err.status);
				}
				const message = err instanceof Error ? err.message : String(err);
				return jsonResponse({ ok: false, error: `连接打印机失败: ${message}` }, 502);
			}
		}

		if (url.pathname === "/api/print") {
			if (request.method !== "POST") {
				return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
			}

			if (!(await verifyAuth(request, env))) {
				return jsonResponse({ ok: false, error: "鉴权失败：请提供有效的 PRINT_TOKEN" }, 401);
			}

			try {
				const vpc = requireVpc(env);
				const parsed = await parsePrintRequest(request);
				const target = resolveTarget(env, parsed.host, parsed.port);
				const result = await sendPrintJob(vpc.binding, target, parsed.bytes, {
					timeoutMs: parsed.timeoutMs,
					readResponse: parsed.readResponse,
				});

				return jsonResponse({
					ok: true,
					message: `已成功发送 ${result.bytesSent} 字节到 ${target.hostname}:${target.port}`,
					target,
					vpcBinding: vpc.name,
					...result,
				});
			} catch (err) {
				if (err instanceof HttpError) {
					return jsonResponse({ ok: false, error: err.message }, err.status);
				}
				const message = err instanceof Error ? err.message : String(err);
				return jsonResponse({ ok: false, error: `打印失败: ${message}` }, 502);
			}
		}

		if (url.pathname.startsWith("/api/")) {
			return jsonResponse({ ok: false, error: "Not Found" }, 404);
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<AppEnv>;
