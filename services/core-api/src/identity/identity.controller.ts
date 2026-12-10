import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { Zod } from "../common/zod.js";
import { AllowMfaPending, clientIp, CurrentUser, Public, type AuthUser } from "../common/auth.js";
import { passwordProblem } from "../crypto/password.js";
import { IdentityService } from "./identity.service.js";

const email = z.email("Enter a valid email address.").max(254).transform((s) => s.toLowerCase());
const RegisterBody = z.object({
  email,
  name: z.string().trim().min(1, "Enter your name.").max(120),
  password: z.string("Choose a password.").superRefine((pw, ctx) => { const p = passwordProblem(pw); if (p) ctx.addIssue({ code: "custom", message: p }); }),
});
const LoginBody = z.object({ email, password: z.string("Enter your password.").min(1, "Enter your password.").max(200) });
const CodeBody = z.object({ code: z.string().trim().regex(/^(\d{6}|[A-Za-z2-9]{5}-?[A-Za-z2-9]{5})$/, "Enter the 6-digit code, or a recovery code like ABCDE-23456.") });

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: req.headers["user-agent"] ?? null });

@Controller()
export class IdentityController {
  constructor(private ids: IdentityService) {}

  @Public() @Post("auth/register")
  register(@Body(new Zod(RegisterBody)) body: z.infer<typeof RegisterBody>, @Req() req: Request) {
    return this.ids.register(body, ctxOf(req));
  }

  @Public() @Post("auth/login") @HttpCode(200)
  login(@Body(new Zod(LoginBody)) body: z.infer<typeof LoginBody>, @Req() req: Request) {
    return this.ids.login(body, ctxOf(req));
  }

  @AllowMfaPending() @Post("auth/mfa/verify") @HttpCode(200)
  verify(@CurrentUser() user: AuthUser, @Body(new Zod(CodeBody)) body: z.infer<typeof CodeBody>, @Req() req: Request) {
    return this.ids.completeMfa(user, body.code, ctxOf(req));
  }

  @Post("auth/mfa/setup") @HttpCode(200)
  setup(@CurrentUser() user: AuthUser) {
    return this.ids.startMfaSetup(user);
  }

  @Post("auth/mfa/enable") @HttpCode(200)
  enable(@CurrentUser() user: AuthUser, @Body(new Zod(CodeBody)) body: z.infer<typeof CodeBody>, @Req() req: Request) {
    return this.ids.enableMfa(user, body.code, ctxOf(req));
  }

  @Post("auth/mfa/recovery-codes") @HttpCode(200)
  recoveryCodes(@CurrentUser() user: AuthUser, @Body(new Zod(CodeBody)) body: z.infer<typeof CodeBody>, @Req() req: Request) {
    return this.ids.regenerateRecoveryCodes(user, body.code, ctxOf(req));
  }

  @AllowMfaPending() @Post("auth/logout") @HttpCode(200)
  logout(@CurrentUser() user: AuthUser) {
    return this.ids.logout(user);
  }

  @Get("auth/sessions")
  sessions(@CurrentUser() user: AuthUser) {
    return this.ids.sessions(user);
  }

  @Delete("auth/sessions/:id")
  revoke(@CurrentUser() user: AuthUser, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.ids.revokeSession(user, id, ctxOf(req));
  }

  @Get("me")
  me(@CurrentUser() user: AuthUser) {
    return this.ids.me(user);
  }
}
