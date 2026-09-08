const axios = require("axios");

async function getProducts() {
    try {
        const response = await axios.get(
            "https://cdn-ind.testnet.deltaex.org/v2/products"
        );

        const ethPerps = response.data.result.filter(
            p => p.contract_type === "perpetual_futures"
        );

        console.log(ethPerps.map(p => ({
            id: p.id,
            symbol: p.symbol,
            type: p.contract_type
        })));

    } catch (error) {
        console.log(error.response?.data || error.message);
    }
}

getProducts();