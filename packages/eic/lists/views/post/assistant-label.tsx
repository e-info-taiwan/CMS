import React from 'react'

const wire = 'M15 23v19a9 9 0 0 0 18 0V17a12 12 0 0 0-24 0v22a6 6 0 0 0 12 0V26'

export function AssistantLabel() {
  return (
    <span className="assistant-label">
      <svg
        width="32"
        height="40"
        viewBox="0 0 44 56"
        aria-hidden="true"
        focusable="false"
      >
        <g transform="rotate(9 22 28)" strokeLinecap="round" fill="none">
          <path d={wire} stroke="#172d40" strokeWidth="5.5" />
          <path d={wire} stroke="#afc4d5" strokeWidth="3.5" />
          <path
            d={wire}
            stroke="#fff"
            strokeWidth="1.3"
            transform="translate(-.6 -.5)"
          />
          <g fill="white" stroke="#172d40" strokeWidth="2">
            <ellipse cx="15" cy="18" rx="7" ry="8.5" />
            <ellipse cx="30" cy="17" rx="7" ry="8.5" />
          </g>
          <g fill="#172d40">
            <ellipse cx="17" cy="19" rx="3" ry="4.5" />
            <ellipse cx="32" cy="18" rx="3" ry="4.5" />
          </g>
          <circle cx="18" cy="17" r="1.2" fill="white" />
          <circle cx="33" cy="16" r="1.2" fill="white" />
          <path
            d="M6 10Q10 4 17 7M26 5Q32 1 38 6"
            stroke="white"
            strokeWidth="5"
          />
          <path
            d="M6 10Q10 4 17 7M26 5Q32 1 38 6"
            stroke="#172d40"
            strokeWidth="3"
          />
        </g>
      </svg>
      編輯助手
    </span>
  )
}
