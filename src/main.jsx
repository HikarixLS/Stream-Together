import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';
import { initSilentHardwareProbe } from './services/hardwareProbe';

// Chạy ngầm kiểm tra cấu hình GPU & codec nén cứng ngay khi vừa mở website
initSilentHardwareProbe();

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
