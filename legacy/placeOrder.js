require("dotenv").config();

const axios = require("axios");
const crypto = require("crypto");

const API_KEY = process.env.DELTA_API_KEY;
const API_SECRET = process.env.DELTA_API_SECRET;


function generateSignature(method, endpoint, body = "") {
    const timestamp = Math.floor(Date.now() / 1000).toString();

    const signatureData =
        method + timestamp + endpoint + body;

    console.log("Signature Data:", signatureData);

    const signature = crypto
        .createHmac("sha256", API_SECRET)
        .update(signatureData)
        .digest("hex");

    console.log("Signature:", signature);
    console.log("Timestamp:", timestamp);

    return {
        signature,
        timestamp
    };
}

async function placeOrder(side) {
    try {
        const endpoint = "/v2/orders";

        const orderData = {
            product_id: 1699,
            size: 2,
            side: side,
            order_type: "market_order"
        };

        const body = JSON.stringify(orderData);

        const { signature, timestamp } =
            generateSignature(
                "POST",
                endpoint,
                body
            );

        const response = await axios.post(
            "https://cdn-ind.testnet.deltaex.org" + endpoint,
            orderData,

            {
                headers: {
                    "api-key": API_KEY,
                    signature,
                    timestamp,
                    "Content-Type":
                        "application/json"
                }
            }
        );


        console.log(response.data);

    } catch (error) {
        console.log(
            error.response?.data ||
            error.message
        );
    }
}

module.exports = placeOrder;