import { NextResponse } from "next/server";
import { GeminiWebApiError } from "./instances.js";

export function apiError(error) {
  const status = error instanceof GeminiWebApiError ? error.status : 500;
  if (status >= 500) {
    console.log("[gemini-web-api]", error);
  }
  return NextResponse.json(
    { error: error?.message || "Gemini Web API request failed" },
    { status }
  );
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}
