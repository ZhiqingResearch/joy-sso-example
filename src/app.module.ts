import { Module, type DynamicModule } from '@nestjs/common'
import { Settings } from './config/settings.js'
import { AuthController } from './modules/auth/auth.controller.js'
import { AuthService } from './modules/auth/auth.service.js'
import { StoreService } from './modules/auth/store.service.js'

@Module({})
export class AppModule {
  static create(settings: Settings): DynamicModule {
    return {
      module: AppModule,
      controllers: [AuthController],
      providers: [{ provide: Settings, useValue: settings }, StoreService, AuthService],
    }
  }
}
