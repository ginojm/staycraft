import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorSnackbarProvider } from './ErrorSnackbar'
import './style.css'
import './buttons.css'

ReactDOM.createRoot(document.getElementById('app')!).render(
  <React.StrictMode>
    <ErrorSnackbarProvider><App /></ErrorSnackbarProvider>
  </React.StrictMode>,
)
