import 'reflect-metadata'
import { resolve } from 'node:path'
import { parse, serialize } from 'cookie'
import { NestFactory } from '@nestjs/core'
import {
  Catch,
  HttpException,
  ValidationPipe,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common'
import type { NestExpressApplication } from '@nestjs/platform-express'
import type { NextFunction, Response } from 'express'
import { AppModule } from './app.module.js'
import { Settings } from './config/settings.js'
import { LoginError, reportFailure } from './common/diagnostics.js'
import type { SiteRequest } from './modules/auth/auth.controller.js'
import { StoreService } from './modules/auth/store.service.js'
import { digest, randomId } from './modules/auth/types.js'

@Catch()
class FailureFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>()
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : exception instanceof LoginError && exception.reason === 'RECOVERY_REQUIRED'
          ? 409
          : 503
    const failure = reportFailure(exception)
    response.setHeader('X-Request-Id', failure.requestId)
    response.status(status).json(failure)
  }
}

export async function createApp(settings: Settings) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.create(settings), {
    logger: false,
    abortOnError: false,
  })
  const store = app.get(StoreService)
  const site = new URL(settings.origin)
  const cookieName = 'folio_guest_' + digest(settings.origin).slice(0, 12)
  const policy = [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "frame-src 'none'",
    "connect-src 'self'",
  ].join('; ')
  app.disable('x-powered-by')
  app.use((req: SiteRequest, res: Response, next: NextFunction) => {
    res.set({
      'Content-Security-Policy': policy,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    if (req.headers.host !== site.host) return res.sendStatus(403)
    next()
  })
  app.useStaticAssets(resolve('public'))
  app.use((req: SiteRequest, res: Response, next: NextFunction) => {
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
      return res.sendStatus(403)
    const raw = parse(req.headers.cookie ?? '')[cookieName]
    const key = raw ? digest(raw) : ''
    const current = key ? store.readBrowser(key) : undefined
    req.rotateBrowser = () => {
      const id = randomId()
      req.browserKey = digest(id)
      if (current) store.rotateBrowser(key, req.browserKey)
      else store.newBrowser(req.browserKey)
      res.setHeader(
        'Set-Cookie',
        serialize(cookieName, id, {
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
          secure: false,
          maxAge: 365 * 86400,
        }),
      )
    }
    if (req.path === '/example/config' && req.method === 'GET' && !current) {
      req.rotateBrowser()
    } else {
      if (!current) return res.sendStatus(401)
      if (
        req.method === 'POST' &&
        (req.headers.origin !== settings.origin || req.headers['x-csrf-token'] !== current.csrf)
      )
        return res.sendStatus(403)
      req.browserKey = key
    }
    next()
  })
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
  app.useGlobalFilters(new FailureFilter())
  return app
}
