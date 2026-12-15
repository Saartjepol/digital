import { mount } from 'svelte';
import './app.css';
import App from './ui/App.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Failed to mount Digital Graffiti Studio: #app container not found.');
}

const app = mount(App, { target });

export default app;
