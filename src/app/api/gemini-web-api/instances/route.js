import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import { createInstance, listInstances } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// GET /api/gemini-web-api/instances
export async function GET() {
  try {
    return NextResponse.json(await listInstances());
  } catch (error) {
    return apiError(error);
  }
}

// POST /api/gemini-web-api/instances
export async function POST(request) {
  try {
    const body = await readJson(request);
    const result = await createInstance(body);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return apiError(error);
  }
}
