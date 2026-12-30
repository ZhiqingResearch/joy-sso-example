import 'reflect-metadata'
import { resolve } from 'node:path'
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
import { SessionCookies, type SiteRequest } from './modules/auth/session-cookies.js'
import { StoreService } from './modules/auth/store.service.js'
import { JoyClient } from './modules/joy/joy-client.js'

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
  const cookies = app.get(SessionCookies)
  const joy = app.get(JoyClient)
  // Start the SDK download and both credentialed and anonymous connections in parallel.
  const loginHints = [
    `<${settings.joy.webOrigin}/sdk/joy-sso.js>; rel=preload; as=script; fetchpriority=high`,
    `<${settings.joy.issuer}>; rel=preconnect`,
    `<${settings.joy.issuer}>; rel=preconnect; crossorigin=anonymous`,
  ].join(', ')
  const policy = [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    `script-src 'self' ${settings.joy.webOrigin}/sdk/joy-sso.js`,
    'frame-src ' + settings.joy.issuer,
    "connect-src 'self' " + settings.joy.issuer,
  ].join('; ')
  app.disable('x-powered-by')
  app.use((req: SiteRequest, res: Response, next: NextFunction) => {
    res.set({
      'Content-Security-Policy': policy,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    })
    if (
      req.headers.host === 'localhost:' + settings.port &&
      req.headers.host !== site.host &&
      req.method === 'GET' &&
      req.originalUrl === '/'
    )
      return res.redirect(302, site.origin + '/')
    if (req.headers.host !== site.host) return res.status(403).json({ error: 'REQUEST_FAILED' })
    if (settings.secret && req.method === 'GET' && (req.path === '/' || req.path === '/index.html')) {
      res.setHeader('Link', loginHints)
      // Share the cached registration check with /login/joy while the browser loads the SDK.
      void joy.verifySetup().catch(reportFailure)
    }
    next()
  })
  app.useStaticAssets(resolve('public'))
  app.use((req: SiteRequest, res: Response, next: NextFunction) => {
    if (
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
      (req.headers.origin !== undefined && req.headers.origin !== site.origin)
    )
      return res.status(403).json({ error: 'REQUEST_FAILED' })
    if (req.method !== 'GET' && req.method !== 'POST')
      return res.status(405).json({ error: 'REQUEST_FAILED' })
    cookies.read(req)
    if (req.method === 'POST') {
      const active = store.readBrowser(req.browserKey)
      if (!active || req.headers.origin !== site.origin || req.headers['x-csrf-token'] !== active.csrf)
        return res.status(403).json({ error: 'REQUEST_FAILED' })
    }
    next()
  })
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
  app.useGlobalFilters(new FailureFilter())
  return app
}
