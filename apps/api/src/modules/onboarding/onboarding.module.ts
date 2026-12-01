import { Module } from '@nestjs/common';
import { StoresModule } from '../stores/stores.module.js';
import {
  ApplicantController,
  ApplicationAdminController,
} from './onboarding.controller.js';
import { OnboardingService } from './onboarding.service.js';
import { OnboardingRepository } from './onboarding.repository.js';
@Module({
  imports: [StoresModule],
  controllers: [ApplicantController, ApplicationAdminController],
  providers: [OnboardingService, OnboardingRepository],
})
export class OnboardingModule {}
