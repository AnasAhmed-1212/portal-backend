import mongoose from "mongoose";
import dns from "node:dns";
import { env } from "./config/env.js";

const connectToDb = async () => {
  try {
    if (!env.mongoUrl) {
      throw new Error("Missing MONGO_URL (or MONGODB_URI) environment variable");
    }

    // Some local DNS proxies refuse the SRV/TXT queries used by MongoDB Atlas.
    // An explicit override affects this Node process, not the system's DNS.
    const dnsServers = (process.env.DNS_SERVERS || "")
      .split(",").map((server) => server.trim()).filter(Boolean);
    if (dnsServers.length) dns.setServers(dnsServers);

    await mongoose.connect(env.mongoUrl, {
      serverSelectionTimeoutMS: 10000,
    });

    console.log("DB connected successfully");
    return mongoose.connection;
  } catch (error) {
    console.error("MongoDB connection failed:", error.message);
    throw error;
  }
};

export default connectToDb;
