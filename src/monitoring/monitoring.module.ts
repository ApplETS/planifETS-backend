import { Module } from '@nestjs/common';
import { PostHog } from 'posthog-node';
import { PostHogInterceptor } from 'posthog-node/nestjs';

import {
  getAppEnvironment,
  isPosthogEnabled,
  POSTHOG_CLIENT,
  PosthogMonitoringService
} from './posthog-monitoring.service';

@Module({
  providers: [
    {
      provide: POSTHOG_CLIENT,
      useFactory: () => {
        const apiKey = process.env.POSTHOG_API_KEY?.trim() ?? '';
        const environment = getAppEnvironment();
        const client = new PostHog(apiKey, {
          host: process.env.POSTHOG_HOST ?? 'https://us.i.posthog.com',
          disabled: !isPosthogEnabled(),
          enableExceptionAutocapture: true,
          // Tags every event, including $exception from PostHogInterceptor and AI events
          before_send: (event) =>
            event && {
              ...event,
              properties: { ...event.properties, environment }
            }
        });
        client.on('error', (err) =>
          console.error('[PostHog] send error:', err)
        );
        return client;
      }
    },
    PosthogMonitoringService,
    {
      provide: PostHogInterceptor,
      useFactory: (posthog: PostHog) =>
        new PostHogInterceptor(posthog, { captureExceptions: true }),
      inject: [POSTHOG_CLIENT]
    }
  ],
  exports: [PosthogMonitoringService, PostHogInterceptor]
})
export class MonitoringModule {}
