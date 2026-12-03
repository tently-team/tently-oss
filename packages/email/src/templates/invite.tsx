import { Button, Section, Text } from '@react-email/components';
import { Layout } from '../components/layout.js';

export interface InviteEmailProps {
  workspaceName: string;
  role: 'owner' | 'member' | 'viewer';
  invitedByLogin: string;
  acceptUrl: string;
}

/** Workspace invitation email. */
export function InviteEmail({ workspaceName, role, invitedByLogin, acceptUrl }: InviteEmailProps) {
  return (
    <Layout preview={`${invitedByLogin} invited you to ${workspaceName} on Tently`}>
      <Text style={heading}>Join {workspaceName} on Tently</Text>
      <Text style={paragraph}>
        <strong>{invitedByLogin}</strong> invited you to the <strong>{workspaceName}</strong>{' '}
        workspace as a <strong>{role}</strong>.
      </Text>
      <Section style={{ padding: '8px 0 4px' }}>
        <Button href={acceptUrl} style={button}>
          Accept invitation
        </Button>
      </Section>
      <Text style={hint}>
        Or paste this link into your browser:
        <br />
        {acceptUrl}
      </Text>
    </Layout>
  );
}

const heading = { color: '#111111', fontSize: '20px', fontWeight: 700, margin: '8px 0' };
const paragraph = { color: '#555555', fontSize: '14px', lineHeight: '22px', margin: '0 0 16px' };
const button = {
  backgroundColor: '#111111',
  borderRadius: '8px',
  color: '#ffffff',
  fontSize: '14px',
  fontWeight: 600,
  padding: '11px 20px',
  textDecoration: 'none',
};
const hint = { color: '#999999', fontSize: '12px', lineHeight: '18px', margin: '16px 0 0' };
