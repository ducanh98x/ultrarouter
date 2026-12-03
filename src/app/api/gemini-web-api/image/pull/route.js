import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import { getDocker, readConfig } from "@/lib/geminiWebApi/instances";
import { isGeminiWebApiLocalImage } from "@/shared/constants/geminiWebApi.js";

export const dynamic = "force-dynamic";

// POST /api/gemini-web-api/image/pull
export async function POST(request) {
  try {
    const body = await readJson(request);
    const config = await readConfig();
    const image = String(body.image || config.image).trim();

    if (isGeminiWebApiLocalImage(image)) {
      return NextResponse.json(
        {
          error: `Image ${image} is a local build and cannot be pulled from a registry. Use Build from source.`,
          image,
        },
        { status: 400 }
      );
    }

    const docker = getDocker();
    const status = await docker.detect();
    if (!status.cli) {
      return NextResponse.json({ error: "Docker CLI chưa được cài." }, { status: 503 });
    }
    if (!status.daemon) {
      return NextResponse.json({ error: status.error || "Docker daemon chưa chạy." }, { status: 503 });
    }

    const result = await docker.pull(image);
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim().slice(-4000);
    return NextResponse.json(
      {
        ok: result.ok,
        image,
        output,
        ...(result.ok ? {} : { error: output.slice(-400) || "Image pull failed" }),
      },
      { status: result.ok ? 200 : 502 }
    );
  } catch (error) {
    return apiError(error);
  }
}
