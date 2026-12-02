import express from 'express';
import cors from 'cors';
import apiRouter from './api.js';
import { startExchangeService } from './services/exchange.js';
import { startExitMonitor } from './services/exitMonitor.js';

const app = express();
const PORT = 3001;

app.use(cors());
app.use(express.json());

app.use('/api', apiRouter);

// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
    console.log(`📊 Funding Arb API running on http://localhost:${PORT}`);
    // Register before the first fetch cycle so the first cycle is already watched.
    startExitMonitor();
    startExchangeService().catch(err => console.error('Exchange service failed to start:', err));
});