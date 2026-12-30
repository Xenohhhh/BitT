
import axios from 'axios'

const API_BASE_URL = import.meta.env.DEV
  ? '/api'
  : 'http://127.0.0.1:3000/api'

const apiClient = axios.create({
  baseURL: API_BASE_URL,
  timeout: 10000,
  headers: {
    'Content-Type': 'application/json',
  },
})

export default apiClient
