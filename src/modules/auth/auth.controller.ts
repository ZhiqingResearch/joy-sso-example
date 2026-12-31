import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Req,
  HttpCode,
  Res,
  Query,
} from '@nestjs/common'
import { Equals, IsEmail, IsOptional, MaxLength } from 'class-validator'
import type { Response } from 'express'
import { AuthService } from './auth.service.js'
import { SessionCookies, type SiteRequest } from './session-cookies.js'
import { LoginError, reportFailure } from '../../common/diagnostics.js'

class LoginParams {
  @Equals('1') sdk!: string
  @IsOptional() @Equals('1') silent?: string
  @IsOptional() @Equals('1') switch?: string
}

class GuestInput {
  @IsEmail() @MaxLength(254) email!: string
}

@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookies: SessionCookies,
  ) {}

  @Get('example/config')
  async config(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    const { data, token } = await this.auth.configuration(req.browserKey, req.marker)
    this.cookies.write(res, token)
    return data
  }

  @Post('demo/guest')
  @HttpCode(200)
  visit(@Req() req: SiteRequest, @Body() input: GuestInput, @Res({ passthrough: true }) res: Response) {
    const { guest, token } = this.auth.visit(req.browserKey, input.email.toLowerCase())
    this.cookies.write(res, token)
    return { guest }
  }

  @Get('auth/joy/session')
  session(@Req() req: SiteRequest) {
    return this.auth.session(req.browserKey)
  }

  @Get('login/joy')
  authorize(@Req() req: SiteRequest, @Query() params: LoginParams) {
    if (params.silent && params.switch) throw new BadRequestException()
    const intent = params.switch ? 'switch' : params.silent ? 'silent' : 'manual'
    return this.auth.authorize(req.browserKey, intent)
  }

  @Get('auth/joy/callback')
  async callback(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    try {
      if (req.path !== '/auth/joy/callback') throw new LoginError('CALLBACK')
      const params = new URLSearchParams(req.originalUrl.slice(req.path.length))
      const token = await this.auth.callback(req.browserKey, params, () => res.destroyed, req.marker)
      if (token === null) return { authenticated: false }
      this.cookies.write(res, token, null)
      return { authenticated: true }
    } catch (error) {
      const failure = reportFailure(error)
      res.setHeader('X-Request-Id', failure.requestId)
      return failure
    }
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    if (
      Object.keys(req.query).length ||
      Number(req.headers['content-length']) ||
      req.headers['transfer-encoding']
    )
      throw new BadRequestException()
    const { token, logout } = this.auth.logout(req.browserKey, req.marker)
    this.cookies.write(res, token, logout)
  }
}
