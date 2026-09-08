require("dotenv").config();

const axios = require("axios");
const crypto = require("crypto");

const API_KEY = process.env.DELTA_API_KEY;
const API_SECRET = process.env.DELTA_API_SECRET;

function generateSignature(method, endpoint, body = "") {
    const timestamp = Math.floor(Date.now() / 1000).toString();

    const signature = crypto
        .createHmac("sha256", API_SECRET)
        .update(method + timestamp + endpoint + body)
        .digest("hex");

    return {
        signature,
        timestamp
    };
}

async function checkPositions() {
    try {

        const endpoint = "/v2/positions?product_id=1699";

        const { signature, timestamp } =
            generateSignature(
                "GET",
                endpoint
            );

        const response = await axios.get(
            "https://cdn-ind.testnet.deltaex.org" + endpoint,
            {
                headers: {
                    "api-key": API_KEY,
                    signature,
                    timestamp,
                    "Content-Type": "application/json"
                }
            }
        );

        console.log(
            JSON.stringify(
                response.data,
                null,
                2
            )
        );

    } catch (error) {
        console.log(
            JSON.stringify(
                error.response?.data,
                null,
                2
            )
        );
    }
}

checkPositions();