import { Body, Container, Head, Hr, Html, Preview, Section, Text } from '@react-email/components';
import type { ReactNode } from 'react';

/**
 * Shared brand shell for every Tently email, so any template added later keeps
 * the invite's look — email-client-safe (inline styles, table layout) courtesy
 * of React Email.
 */
export function Layout({ preview, children }: { preview: string; children: ReactNode }) {
  return (
    <Html>
      <Head />
      <Preview>{preview}</Preview>
      <Body style={body}>
        <Container style={container}>
          <Section style={header}>
            <Text style={brand}>Tently</Text>
          </Section>
          {children}
          <Hr style={hr} />
          <Text style={footer}>Tently — the institutional memory layer for your codebase.</Text>
        </Container>
      </Body>
    </Html>
  );
}

const body = {
  backgroundColor: '#f5f5f5',
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  margin: 0,
  padding: '24px 0',
};
const container = {
  backgroundColor: '#ffffff',
  border: '1px solid #eaeaea',
  borderRadius: '12px',
  margin: '0 auto',
  maxWidth: '520px',
  padding: '32px',
};
const header = { paddingBottom: '8px' };
const brand = { color: '#111111', fontSize: '18px', fontWeight: 700, margin: 0 };
const hr = { borderColor: '#eaeaea', margin: '28px 0 12px' };
const footer = { color: '#999999', fontSize: '12px', margin: 0 };
