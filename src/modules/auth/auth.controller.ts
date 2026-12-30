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
}

class GuestInput {
  @IsEmail() @MaxLength(254) email!: string
}

function readLogoutMode(req: SiteRequest): 'normal' | 'complete' {
  if (Object.keys(req.query).length) throw new BadRequestException()
  // Express can give an empty body and an explicit JSON object the same shape.
  if (!Number(req.headers['content-length']) && !req.headers['transfer-encoding']) return 'normal'
  const body: unknown = req.body
  if (
    req.is('application/json') &&
    body &&
    typeof body === 'object' &&
    Object.keys(body).length === 1 &&
    'mode' in body &&
    body.mode === 'complete'
  )
    return 'complete'
  throw new BadRequestException()
}

@Controller()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookies: SessionCookies,
  ) {}

  @Get('example/config')
  config(@Req() req: SiteRequest, @Res({ passthrough: true }) res: Response) {
    const { data, token, restoreMarker } = this.auth.configuration(req.browserKey, req.marker)
    this.cookies.write(res, token, restoreMarker)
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
    return this.auth.session(req.browserKey, req.marker)
  }

  @Get('login/joy')
  authorize(@Req() req: SiteRequest, @Query() params: LoginParams) {
    return this.auth.authorize(req.browserKey, params.silent === '1', req.marker)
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
    const isComplete = readLogoutMode(req) === 'complete'
    const { token, logout } = this.auth.logout(req.browserKey, isComplete, req.marker)
    this.cookies.write(res, token, logout)
    if (isComplete) res.setHeader('X-Joy-Logout-Mode', 'complete')
  }
}
