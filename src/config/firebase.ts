import { initializeApp } from 'firebase/app';
import { getDatabase } from 'firebase/database';

const firebaseConfig = {
  apiKey: 'AIzaSyCYYwM6FBAqcZidfTVHmXaUObo1XC1XUVY',
  authDomain: 'stream-togethers.firebaseapp.com',
  databaseURL: 'https://stream-togethers-default-rtdb.asia-southeast1.firebasedatabase.app',
  projectId: 'stream-togethers',
  storageBucket: 'stream-togethers.firebasestorage.app',
  messagingSenderId: '586051343697',
  appId: '1:586051343697:web:7dce853671ee46b838af70',
};

export const firebaseApp = initializeApp(firebaseConfig);
export const db = getDatabase(firebaseApp);
