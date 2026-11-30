import { Injectable } from '@nestjs/common';

export interface AppStatus {
  service: string;
  status: 'ok';
}

@Injectable()
export class AppService {
  getStatus(): AppStatus {
    return {
      service: 'order-flow-api',
      status: 'ok',
    };
  }
}
