import fs from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import { getDocker } from "@/lib/geminiWebApi/instances";
import {
  GEMINI_WEB_API_DEFAULT_IMAGE,
  GEMINI_WEB_API_VENDOR_DIR,
} from "@/shared/constants/geminiWebApi.js";

export const dynamic = "force-dynamic";

const VENDOR_DIR = path.join(process.cwd(), GEMINI_WEB_API_VENDOR_DIR);

// POST /api/gemini-web-api/image/build — rebuild the image from the vendored fork.
export async function POST(request) {
  try {
    const body = await readJson(request);
    const contextDir = VENDOR_DIR;

    try {
      await fs.access(path.join(contextDir, "Dockerfile"));
    } catch {
      return NextResponse.json(
        { error: `Không thấy source tại ${contextDir} (cần Dockerfile).` },
        { status: 400 }
      );
    }

    const tag = String(body.tag || "").trim() || GEMINI_WEB_API_DEFAULT_IMAGE;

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
        output,
        ...(result.ok ? {} : { error: output.slice(-400) || "Image build failed" }),
      },
      { status: result.ok ? 200 : 502 }
    );
  } catch (error) {
    return apiError(error);
  }
}
