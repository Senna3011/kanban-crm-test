import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/server/auth';
import prisma from '@/lib/prisma';

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const resolvedParams = await params;
  const leadId = resolvedParams.id;
  const tenantId = (session.user as any).tenantId;

  const lead = await prisma.outreachLead.findFirst({
    where: {
      id: leadId,
      campaign: { tenantId },
    },
  });

  if (!lead) {
    return NextResponse.json({ error: 'Lead not found or unauthorized' }, { status: 404 });
  }

  try {
    const body = await req.json();
    const {
      aiDraftSubject,
      aiDraftBody,
      dripDraftSubject,
      dripDraftBody,
      email,
      fullName,
      jobTitle,
      companyName,
      status,
      metadata,
    } = body;

    const updated = await prisma.outreachLead.update({
      where: { id: leadId },
      data: {
        ...(aiDraftSubject !== undefined && { aiDraftSubject }),
        ...(aiDraftBody !== undefined && { aiDraftBody }),
        ...(dripDraftSubject !== undefined && { dripDraftSubject }),
        ...(dripDraftBody !== undefined && { dripDraftBody }),
        ...(email !== undefined && { email }),
        ...(fullName !== undefined && { fullName }),
        ...(jobTitle !== undefined && { jobTitle }),
        ...(companyName !== undefined && { companyName }),
        ...(status !== undefined && { status }),
        ...(metadata !== undefined && { metadata }),
      },
    });

    return NextResponse.json(updated);
  } catch (error: any) {
    console.error('[API OUTREACH LEAD PATCH] Error:', error);
    return NextResponse.json({ error: error.message || 'Failed to update lead' }, { status: 500 });
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  const session = await getServerSession(authOptions);
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const resolvedParams = await params;
  const leadId = resolvedParams.id;
  const tenantId = (session.user as any).tenantId;

  const lead = await prisma.outreachLead.findFirst({
    where: { id: leadId, campaign: { tenantId } },
    select: { id: true },
  });
  if (!lead) {
    return NextResponse.json({ error: 'Lead not found or unauthorized' }, { status: 404 });
  }

  await prisma.outreachLead.delete({ where: { id: leadId } });
  return NextResponse.json({ success: true });
}
