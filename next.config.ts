import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    '/api/hr/weekly-pdf': ['./public/hr/leave_form_template.pdf', './public/fonts/NotoSansKR-Regular.ttf'],
  },
};

export default nextConfig;
