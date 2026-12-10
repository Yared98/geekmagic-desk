// Utilitários HTTP nativos (node:http / node:https) e leitura limitada de stdin/body.

import http from "node:http";
import https from "node:https";

/**
 * Faz requisição HTTP/HTTPS retornando { status, headers, text, json }.
 * Usa apenas módulos nativos e respeita timeout estrito.
 */
export function requestJson(urlStr, { method = "GET", headers = {}, body, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }

    const transport = parsed.protocol === "https:" ? https : http;
    const payload =
      body === undefined || body === null
        ? null
        : typeof body === "string" || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body);

    const reqHeaders = { ...headers };
    if (payload !== null) {
      if (!reqHeaders["Content-Type"] && !reqHeaders["content-type"]) {
        reqHeaders["Content-Type"] = "application/json";
      }
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const req = transport.request(
      parsed,
      {
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total <= 256 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          done(resolve, {
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
          });
        });
        res.on("error", (err) => done(reject, err));
      },
    );

    const timer = setTimeout(() => {
      const err = new Error(`Request timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      req.destroy(err);
      done(reject, err);
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err) => done(reject, err));

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Lê o corpo de um IncomingMessage com limite estrito em bytes.
 */
export function readHttpBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        const err = new Error("Payload Too Large");
        err.code = "PAYLOAD_TOO_LARGE";
        resolve({ tooLarge: true, text: "" });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (tooLarge) return;
      resolve({
        tooLarge: false,
        text: Buffer.concat(chunks).toString("utf8"),
      });
    });

    req.on("error", (err) => reject(err));
  });
}

/**
 * Lê stdin com limite de bytes (padrão 1 MB) e timeout (padrão 2 s).
 * Em excesso ou timeout, devolve null sem lançar erro.
 */
export function readStdinBounded(
  stream = process.stdin,
  { maxBytes = 1024 * 1024, timeoutMs = 2000 } = {},
) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.readableEnded) {
      resolve("");
      return;
    }

    const chunks = [];
    let total = 0;
    let finished = false;

    const finish = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      resolve(value);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > maxBytes) {
        try {
          stream.pause?.();
          stream.unref?.();
        } catch {
          // ignore
        }
        finish(null);
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = () => {
      finish(null);
    };

    const timer = setTimeout(() => {
      try {
        stream.pause?.();
        stream.unref?.();
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.resume?.();
  });
}
