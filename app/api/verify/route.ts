import { NextResponse } from "next/server";
import { certificateId, currentCertificateReview, verifySigned, type Certificate } from "@/lib/cert";

/** POST a signed certificate ({certificate, signature}); answers whether the signature matches the published key. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { certificate?: Certificate; signature?: string } | null;
  const cache = { "Cache-Control": "no-store" };
  if (!body?.certificate || typeof body.signature !== "string") return NextResponse.json({ valid: false, error: "expected {certificate, signature}" }, { status: 400, headers: cache });
  const headers = { ...cache, "Access-Control-Allow-Origin": "*" };
  const { certificate, signature } = body;
  if (!(await verifySigned({ certificate, signature }))) return NextResponse.json({ valid: false, id: null }, { headers });
  return NextResponse.json({ valid: true, id: await certificateId(certificate), currentReview: currentCertificateReview(certificate) }, { headers });
}
