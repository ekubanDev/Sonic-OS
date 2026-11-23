import { INestApplication, ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { AppConfigService } from './config/app-config.service';

/**
 * HTTP pipeline configuration shared by main.ts and the integration tests, so
 * tests exercise exactly the production middleware stack.
 */
export function configureApp(app: INestApplication): void {
  const config = app.get(AppConfigService);
  const express = app as NestExpressApplication;

  const trustProxy = config.get('TRUST_PROXY');
  express.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
  express.disable('x-powered-by');

  app.use(helmet());
  app.use(cookieParser());

  const origins = (config.get('CORS_ORIGINS') ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  if (origins.length > 0) {
    // Explicit allow-list only. Credentials (cookies) are allowed for these origins.
    app.enableCors({ origin: origins, credentials: true, allowedHeaders: ['Content-Type', 'Authorization', 'X-Sonic-CSRF', 'X-Request-Id'] });
  }

  app.setGlobalPrefix('api/v1');
  // whitelist + forbidNonWhitelisted rejects unknown fields, blocking mass-assignment
  // (e.g. sending `tenantId` or `rank` where the DTO does not declare it).
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
}
