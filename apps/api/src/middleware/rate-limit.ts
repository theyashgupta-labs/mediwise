import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { TextLocale } from "@mediwise/engine";
import type { Context, Next } from "hono";
import {
  convertIPv4BinaryToString,
  convertIPv4MappedIPv6ToIPv4,
  convertIPv6ToBinary,
  isIPv4MappedIPv6,
} from "hono/utils/ipaddr";
import { requestLocale } from "../common/locale.js";
import { problem } from "../common/problem.js";
import type { AuthEnv } from "./auth.js";

const hourMs = 60 * 60 * 1000;
const maxKeys = 10_000;

type HourlyLimit<C extends Context> = {
  perHour: number;
  method: string;
  key: (c: C) => string;
  detail: Record<TextLocale, string>;
};

/** ponytail: Counts live in this process, so move them to Postgres before running multiple API instances. */
export function hourlyLimit<C extends Context>({ perHour, method, key, detail }: HourlyLimit<C>) {
  const seenAt = new Map<string, number[]>();
  const limit = async (c: C, next: Next) => {
    if ((c.req.method === "HEAD" ? "GET" : c.req.method) !== method) return next();
    const now = Date.now();
    const cutoff = now - hourMs;
    for (const [storedId, timestamps] of seenAt) {
      const newest = timestamps.at(-1);
      if (newest !== undefined && newest > cutoff) break;
      seenAt.delete(storedId);
    }
    const id = createHash("sha256").update(key(c)).digest("hex");
    const recent = (seenAt.get(id) ?? []).filter((at) => at > cutoff);
    const oldest = recent[0];
    if (oldest !== undefined && recent.length >= perHour) {
      c.header("Retry-After", String(Math.ceil((oldest + hourMs - now) / 1000)));
      return problem(c, 429, "Too Many Requests", detail[requestLocale(c)]);
    }
    seenAt.delete(id);
    seenAt.set(id, [...recent, now]);
    if (seenAt.size > maxKeys) {
      const first = seenAt.keys().next();
      if (!first.done) seenAt.delete(first.value);
    }
    await next();
  };
  return Object.assign(limit, { keys: () => [...seenAt.keys()] });
}

/** Cloudflare sets CF-Connecting-IP on public requests to Render and rejects client-supplied copies. */
function clientIp(c: Context) {
  const ip = c.req.header("CF-Connecting-IP");
  if (!ip || ip.includes("%")) return "unknown";
  const version = isIP(ip);
  if (!version) return "unknown";
  if (version === 4) return ip;
  const address = convertIPv6ToBinary(ip);
  if (isIPv4MappedIPv6(address)) {
    return convertIPv4BinaryToString(convertIPv4MappedIPv6ToIPv4(address));
  }
  return `ipv6:${address >> 64n}`;
}

/** Each report costs a Claude call, so limit spend per account. */
export const reportCreateLimit = hourlyLimit<Context<AuthEnv>>({
  perHour: 10,
  method: "POST",
  key: (c) => c.var.userId,
  detail: {
    en: "You can add 10 reports in one hour. Try again later.",
    hi: "आप एक घंटे में 10 रिपोर्ट जोड़ सकते हैं। बाद में फिर से कोशिश करें।",
  },
});

export const shareViewLimit = hourlyLimit({
  perHour: 60,
  method: "GET",
  key: clientIp,
  detail: {
    en: "We received too many requests for shared links in the last hour. Try again later.",
    hi: "पिछले एक घंटे में साझा लिंक के लिए हमें बहुत ज़्यादा अनुरोध मिले। बाद में फिर से कोशिश करें।",
  },
});

const accountDetail = {
  en: "You can do this 5 times in one hour. Try again later.",
  hi: "आप यह एक घंटे में 5 बार कर सकते हैं। बाद में फिर से कोशिश करें।",
};

export const accountDeleteLimit = hourlyLimit<Context<AuthEnv>>({
  perHour: 5,
  method: "DELETE",
  key: (c) => c.var.userId,
  detail: accountDetail,
});

export const accountExportLimit = hourlyLimit<Context<AuthEnv>>({
  perHour: 5,
  method: "GET",
  key: (c) => c.var.userId,
  detail: accountDetail,
});

function userLimit(method: "GET" | "POST", perHour: number) {
  return hourlyLimit<Context<AuthEnv>>({
    perHour,
    method,
    key: (c) => c.var.userId,
    detail: {
      en: `You can do this ${perHour} times in one hour. Try again later.`,
      hi: `आप यह एक घंटे में ${perHour} बार कर सकते हैं। बाद में फिर से कोशिश करें।`,
    },
  });
}

export const questionPackLimit = userLimit("POST", 60);
export const profileExportLimit = userLimit("GET", 120);
export const yearReviewIntroLimit = userLimit("POST", 120);
export const episodeViewLimit = userLimit("GET", 1200);
export const reportUploadedLimit = userLimit("POST", 120);
export const reportRetryLimit = userLimit("POST", 120);
export const reportTranslationLimit = userLimit("POST", 300);
export const shareCreateLimit = userLimit("POST", 120);
export const adminRetryLimit = userLimit("POST", 300);
