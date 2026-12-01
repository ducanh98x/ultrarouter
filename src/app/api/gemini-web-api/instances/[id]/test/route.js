import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import { testConnection } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// POST /api/gemini-web-api/instances/[id]/test
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const body = await readJson(request);
    const result = await testConnection(id, {
      deep: body.deep === true,
      model: typeof body.model === "string" ? body.model : "",
    });
    return NextResponse.json(result);
  } catch (error) {
    return apiError(error);
  }
}
