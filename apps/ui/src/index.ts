import '@flow/design-system/styles.css'
import './styles.css'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app'

const root = document.getElementById('root')
if (!root) throw new Error('Missing root element')
createRoot(root).render(createElement(App))
