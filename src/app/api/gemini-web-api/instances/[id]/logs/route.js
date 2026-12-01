import { NextResponse } from "next/server";
import { apiError } from "@/lib/geminiWebApi/api";
import { getInstanceLogs } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// GET /api/gemini-web-api/instances/[id]/logs?tail=200
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const requested = Number(searchParams.get("tail") || 200);
    const tail = Number.isFinite(requested) ? Math.min(1000, Math.max(1, Math.round(requested))) : 200;
    return NextResponse.json(await getInstanceLogs(id, tail));
  } catch (error) {
    return apiError(error);
  }
}
