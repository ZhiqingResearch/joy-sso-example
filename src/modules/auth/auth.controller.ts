import { Controller, Get, Post, Body, Req, HttpCode } from '@nestjs/common'
import type { Request } from 'express'
import { IsEmail, MaxLength } from 'class-validator'
import { AuthService } from './auth.service.js'

export interface SiteRequest extends Request {
  browserKey: string
  rotateBrowser: () => void
}
class GuestInput {
  @IsEmail() @MaxLength(254) email!: string
}
@Controller()
export class AuthController {
  constructor(private readonly auth: AuthService) {}
  @Get('example/config')
  config(@Req() req: SiteRequest) {
    return this.auth.configuration(req.browserKey)
  }

  @Post('demo/guest')
  @HttpCode(200)
  visit(@Req() req: SiteRequest, @Body() input: GuestInput) {
    const guest = this.auth.visit(req.browserKey, input.email.toLowerCase())
    req.rotateBrowser()
    return { guest }
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: SiteRequest) {
    this.auth.logout(req.browserKey)
    req.rotateBrowser()
  }
}
