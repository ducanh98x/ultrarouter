import { NextResponse } from "next/server";
import { apiError } from "@/lib/geminiWebApi/api";
import { cleanupOrphans } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// POST /api/gemini-web-api/orphans/cleanup
export async function POST() {
  try {
    return NextResponse.json(await cleanupOrphans());
  } catch (error) {
    return apiError(error);
  }
}
