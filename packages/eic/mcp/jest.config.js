/* eslint-disable @typescript-eslint/no-var-requires */
/* eslint-env node */
const path = require('path')
module.exports = {
  rootDir: '..',
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/mcp/**/*.test.js',
    '<rootDir>/services/google-oauth.test.js',
    '<rootDir>/services/data-service.test.js',
  ],
  transform: {
    '^.+\\.[jt]sx?$': [
      'babel-jest',
      { configFile: path.resolve(__dirname, '../../../babel.config.js') },
    ],
  },
  watchman: false,
}
