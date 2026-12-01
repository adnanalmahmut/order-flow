import { Module } from '@nestjs/common';
import {
  AdminPaymentsController,
  CustomerPaymentsController,
} from './payments.controller.js';
import { PaymentsRepository } from './payments.repository.js';
import { PaymentsService } from './payments.service.js';

@Module({
  controllers: [CustomerPaymentsController, AdminPaymentsController],
  providers: [PaymentsRepository, PaymentsService],
})
export class PaymentsModule {}
