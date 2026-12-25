import { Controller, Get, Post, Req, HttpCode, Res, Query } from '@nestjs/common'
import { Equals, IsOptional } from 'class-validator'
import type { Response } from 'express'
import { AuthService } from './auth.service.js'
import { SessionCookies, type SiteRequest } from './session-cookies.js'
import { LoginError, reportFailure } from '../../common/diagnostics.js'

class LoginParams {
  @Equals('1') sdk!: string
  @IsOptional() @Equals('1') silent?: string
}

@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookies: SessionCookies,
  ) {}

  @Get('example/config')
  config(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    const { data, token } = this.auth.configuration(req.browserKey)
    if (token) this.cookies.write(res, token)
    return data
  }

  @Get('auth/joy/session')
  session(@Req() req: SiteRequest) {
    return this.auth.session(req.browserKey)
  }

  @Get('login/joy')
  authorize(@Req() req: SiteRequest, @Query() params: LoginParams) {
    return this.auth.authorize(req.browserKey, params.silent === '1')
  }

  @Get('auth/joy/callback')
  async callback(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    try {
      if (req.path !== '/auth/joy/callback') throw new LoginError('CALLBACK')
      const params = new URLSearchParams(req.originalUrl.slice(req.path.length))
      const token = await this.auth.callback(req.browserKey, params, req.marker)
      this.cookies.write(res, token, null)
      return { authenticated: true }
    } catch (error) {
      const failure = reportFailure(error)
      res.setHeader('X-Request-Id', failure.requestId)
      return failure
    }
  }

  @Post('auth/joy/cancel')
  @HttpCode(204)
  cancel(@Req() req: SiteRequest) {
    this.auth.cancel(req.browserKey)
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    const { token, logout } = this.auth.logout(req.browserKey, req.marker)
    this.cookies.write(res, token, logout)
  }
}
