import { Provide } from '@midwayjs/core';

@Provide()
export class HealthService {
  getHealth() {
    return {
      name: 'AI Knowledge Hub',
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
  }
}
