import { NextResponse } from "next/server";
import { apiError, readJson } from "@/lib/geminiWebApi/api";
import {
  deleteInstance,
  getInstance,
  updateInstance,
} from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

// GET /api/gemini-web-api/instances/[id]
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    return NextResponse.json({ connection: await getInstance(id) });
  } catch (error) {
    return apiError(error);
  }
}

// PUT /api/gemini-web-api/instances/[id]
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await readJson(request);
    const connection = await updateInstance(id, body);
    return NextResponse.json({ connection });
  } catch (error) {
    return apiError(error);
  }
}

// DELETE /api/gemini-web-api/instances/[id]
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    return NextResponse.json(await deleteInstance(id));
  } catch (error) {
    return apiError(error);
  }
}
