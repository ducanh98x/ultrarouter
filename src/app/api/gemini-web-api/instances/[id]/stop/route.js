import { NextResponse } from "next/server";
import { apiError } from "@/lib/geminiWebApi/api";
import { stopInstance, toPublicConnection } from "@/lib/geminiWebApi/instances";

export const dynamic = "force-dynamic";

export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const connection = await stopInstance(id);
    return NextResponse.json({ connection: toPublicConnection(connection) });
  } catch (error) {
    return apiError(error);
  }
}
