// Stub for future notifications (Telegram / Discord)
function sendAlert(message) {
    console.log(`[ALERT] ${new Date().toISOString()}: ${message}`);
    // Future: implement axios POST to Discord webhook or Telegram bot API here
}

module.exports = {
    sendAlert
};
