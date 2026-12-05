// src/web/app.tsx — 控制台入口（页面实现按域拆在 pages/、AppShell.tsx、shared.tsx）
import { createRoot } from 'react-dom/client'
import App from './AppShell'

createRoot(document.getElementById('root')!).render(<App />)
