import { Environment } from './environment.model';

export const environment: Environment = {
  production: true,
  // apiUrl: 'https://posbackend-production-9320.up.railway.app', // Set this to your production API URL
  apiUrl: 'https://pos-backend-9ugb.onrender.com/api', // Set this to your production API URL
  storeName: 'CHASESPOT FRYZ',
  storePhone: '0111 435 964',
  // tillNumber: '3095862', // old till number
  tillNumber: '3437693',
  // Local print agent on the till — see print-agent/README.md.
  printAgentUrl: 'http://127.0.0.1:9101',
};
