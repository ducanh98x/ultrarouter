import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import { getDocker } from "@/lib/geminiWebApi/instances";
import {
  GEMINI_WEB_API_LOCAL_IMAGE,
  GEMINI_WEB_API_SOURCE_URL,
  GEMINI_WEB_API_VENDOR_DIR,
} from "@/shared/constants/geminiWebApi.js";

export const dynamic = "force-dynamic";

/**
 * Candidate source directories, in resolution order:
 * 1. ULTRAROUTER_VENDOR_DIR (explicit override, e.g. an unpacked checkout)
 * 2. <cwd>/vendor/gemini-web-to-api (git checkout / source install)
 * 3. <cwd>/app/vendor/gemini-web-to-api (published CLI layout)
 * 4. <appRoot>/vendor/gemini-web-to-api (optional caller-provided root)
 */
export function geminiWebApiVendorDirCandidates({
  env = process.env,
  cwd = process.cwd(),
  appRoot = "",
} = {}) {
  const candidates = [];
  const add = (value) => {
    const dir = String(value || "").trim();
    if (dir && !candidates.includes(dir)) candidates.push(dir);
  };

  add(env.ULTRAROUTER_VENDOR_DIR);
  add(path.join(cwd, GEMINI_WEB_API_VENDOR_DIR));
  add(path.join(cwd, "app", GEMINI_WEB_API_VENDOR_DIR));
  if (appRoot) add(path.join(appRoot, GEMINI_WEB_API_VENDOR_DIR));

  return candidates;
}

/**
 * Pure resolver: the first candidate that contains a Dockerfile, or null.
 * `exists` is injectable so the resolution order is unit-testable without a
 * source checkout.
 */
export function resolveVendorDir({
  env = process.env,
  cwd = process.cwd(),
  appRoot = "",
  exists = (dir) => fs.existsSync(path.join(dir, "Dockerfile")),
} = {}) {
  return geminiWebApiVendorDirCandidates({ env, cwd, appRoot }).find(exists) || null;
}

// POST /api/gemini-web-api/image/build — rebuild the image from the vendored fork.
export async function POST(request) {
  try {
    const body = await readJson(request);
    const checked = geminiWebApiVendorDirCandidates();
    const contextDir = resolveVendorDir();

    if (!contextDir) {
      return NextResponse.json(
        {
          error:
            `Không thấy source gemini-web-to-api (cần Dockerfile). Đã kiểm tra: ${checked.join(", ")}. ` +
            `Xem ${GEMINI_WEB_API_SOURCE_URL}.`,
          sourceUrl: GEMINI_WEB_API_SOURCE_URL,
          checked,
        },
        { status: 400 }
      );
    }

    const tag = String(body.tag || "").trim() || GEMINI_WEB_API_LOCAL_IMAGE;

    const docker = getDocker();
    const status = await docker.detect();
    if (!status.cli || !status.daemon) {
      return NextResponse.json({ error: status.error || "Docker chưa sẵn sàng." }, { status: 503 });
    }

    const result = await docker.build(tag, contextDir);
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim().slice(-6000);
    return NextResponse.json(
      {
        ok: result.ok,
        tag,
        contextDir,
        sourceUrl: GEMINI_WEB_API_SOURCE_URL,
        output,
        ...(result.ok ? {} : { error: output.slice(-400) || "Image build failed" }),
      },
      { status: result.ok ? 200 : 502 }
    );
  } catch (error) {
    return apiError(error);
  }
}
