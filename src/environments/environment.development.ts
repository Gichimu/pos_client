import { Environment } from './environment.model';

export const environment: Environment = {
  production: false,
  // apiUrl: 'http://localhost:3080/api',
  // apiUrl: 'https://posbackend-production-9320.up.railway.app/api',
  apiUrl: 'https://pos-backend-9ugb.onrender.com/api',
  storeName: 'CHASESPOT FRYZ',
  storePhone: '0111 435 964',
  // tillNumber: '3095862', // old till number
  tillNumber: '3437693',
  // Local print agent on the till — run `npm run agent:install` there, or see its README.
  printAgentUrl: 'http://127.0.0.1:9101',
};
