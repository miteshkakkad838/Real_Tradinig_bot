const axios = require("axios");

async function getEthPrice() {
    try {
        const response = await axios.get(
            "https://api.india.delta.exchange/v2/tickers"
        );

        const eth = response.data.result.find(
            item => item.symbol === "ETHUSD"
        );

        console.log("ETH Data:");
        console.log(eth);

    } catch (error) {
        console.error(error.message);
    }
}

getEthPrice();