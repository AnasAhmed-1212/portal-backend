import mongoose from "mongoose";

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true
  },
  email: {
    type: String,
    required: true
  },
  password: {
    type: String,
    required: true
  },
  role: {
    type: String,
    enum: ["admin", "Employee"],
    required: true
  },
  // Link user to a seller for multi-tenancy
  sellerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Seller',
    default: null // Admin users have null sellerId
  },
  // User activation status
  isActive: {
    type: Boolean,
    default: true
  },
  profileImage: {
    type: String
  },
  canManagePetroleumInvoices: { type: Boolean, default: false },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
});

const User = mongoose.model("User", userSchema);
export default User;
