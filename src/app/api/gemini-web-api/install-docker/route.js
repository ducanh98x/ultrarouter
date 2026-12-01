import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import { getDocker } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// POST /api/gemini-web-api/install-docker
export async function POST(request) {
  try {
    const body = await readJson(request);
    const docker = getDocker();
    const result = await docker.installLinux({ dryRun: body.dryRun === true });
    return NextResponse.json(result);
  } catch (error) {
    return apiError(error);
  }
}
