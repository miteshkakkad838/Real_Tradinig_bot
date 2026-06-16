require('dotenv').config();

console.log('API Key Loaded:', process.env.DELTA_API_KEY ? 'YES' : 'NO');
console.log('API Secret Loaded:', process.env.DELTA_API_SECRET ? 'YES' : 'NO');