import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  year: {type: String, required: true}, email: {type: String, required: true},
  name: {type: String, required: true}, subject: {type: String, required: true}, centres: [String],
  facultyId: String, serialNumber: String, contact: String, projectManager: String,
  mentor: String, degree: String, college: String, passingYear: String, joiningDate: String,
}, {timestamps: true});
schema.index({year: 1, email: 1, subject: 1}, {unique: true});
export default mongoose.model('FacultyProfile', schema);
