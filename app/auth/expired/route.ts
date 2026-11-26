import { NextResponse, type NextRequest } from "next/server";
import { clearAuthCookies } from "../clear-cookies";

/**
 * GET /auth/expired → my login cookie is old or not valid any more:
 * delete it and open the login page (without this, the proxy would send me back and forth).
 */
export function GET(request: NextRequest) {
  return clearAuthCookies(request, NextResponse.redirect(new URL("/login?expired=1", request.url)));
}
