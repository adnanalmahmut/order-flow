import { Module } from '@nestjs/common';
import { StoresFacade } from './stores.facade.js';
@Module({ providers: [StoresFacade], exports: [StoresFacade] })
export class StoresModule {}
