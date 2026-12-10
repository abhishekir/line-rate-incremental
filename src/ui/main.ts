import './style.css';
import { App, exposeDebug } from './app';

const app = new App(document.getElementById('app')!);
exposeDebug(app);
