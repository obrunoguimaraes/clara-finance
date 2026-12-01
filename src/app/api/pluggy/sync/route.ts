import { NextRequest, NextResponse } from "next/server";
import { apiError, AppError, guardWrite, modeOf } from "@/lib/http";
import { syncAll } from "@/lib/pluggy";
export async function POST(request: NextRequest) {
  try {
    guardWrite(request);
    const mode = modeOf(request);
    if (mode === "demo")
      throw new AppError(
        "A sincronização não está disponível nos dados fictícios.",
      );
    const results = await syncAll(mode);
    return NextResponse.json(
      { results },
      { status: results.every((row) => !row.ok) ? 502 : 200 },
    );
  } catch (error) {
    return apiError(error);
  }
}
